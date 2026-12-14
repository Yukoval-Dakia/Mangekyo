import { assessWithAgent } from './skills/assessment-skill.ts';
import { authorQuestionsWithModel } from './skills/question-author-skill.ts';
import { deps, mockChat, toolCall } from './test/chat.ts';
import { deriveDialoguePacingMode } from '../../modules/learner/views/dialogue-pacing.ts';
import { detectSafetyFallback } from '../../modules/learner/views/autonomy-fading.ts';
import { composeCompanionDynamicPrompt, selectTeachingSkills } from './teaching-skills.ts';
import { expect, it } from 'vitest';
import { goldenPassThreshold, runGoldenRegressions } from './golden-regression.ts';
import { companionScenarios } from './test/golden/companion.ts';
import { scoutScenarios } from './test/golden/scout.ts';
import { toolScenarios } from './test/golden/tools.ts';

it('runs the 15 Scout, 10 tool and 3 companion golden regressions', async () => {
  expect(scoutScenarios).toHaveLength(15);
  expect(toolScenarios).toHaveLength(10);
  expect(companionScenarios).toHaveLength(3);
  const report = await runGoldenRegressions([...scoutScenarios, ...toolScenarios, ...companionScenarios]);
  const failures = report.results.filter(result => !result.passed);
  expect(failures.map(({ scenario, error }) => `${scenario.name}: ${String(error)}`)).toEqual([]);
  expect(report).toMatchObject({ total: 28, passed: 28, repairs: 7 });
  for (const rate of [report.passRate, report.triageRate, report.healingRate])
    expect(rate).toBeGreaterThanOrEqual(goldenPassThreshold);
}, 60_000);

it('连续受挫停追问切换直观锚点', () => {
  const safetyFallbackReason = detectSafetyFallback({ localHour: 14, consecutiveFailures: 2 });
  const decision = deriveDialoguePacingMode({ safetyFallbackReason, overriddenByLearner: false });
  expect(decision.mode).toBe('stop_grilling_anchor');
  const signals = { dialoguePacing: 'stop_grilling_anchor' as const, coldStartEmpty: true, hasOldMistake: true };
  expect(selectTeachingSkills(signals).skills.map(skill => skill.id)).toEqual(['master-teacher-craft']);
  const prompt = composeCompanionDynamicPrompt({ signals });
  expect(prompt).toContain('停止追问，只给 1 个直观锚点');
  expect(prompt).not.toMatch(/第四拍|轻钩子|微冲刺/);
  const sealed = composeCompanionDynamicPrompt({ signals: { ...signals, sealedAssessment: true } });
  expect(sealed).toContain('封卷评估期');
  expect(sealed).toContain('绝不泄露答案');
});

const acid = '0.10 mol/L 乙酸，Ka = 1.8 × 10⁻⁵，按弱酸近似求 pH，保留两位小数。';

it.each([
  {
    title: '4286F353', prompt: '设计实验验证甲状腺激素负反馈抑制垂体分泌 TSH，自变量和因变量各列两项。',
    answer: '提高甲状腺激素浓度，TSH 分泌量下降。', rubric: ['下降和无差异两种情形各一分'],
    kind: 'conflicting-criterion', detail: '验证性实验要求了多个自变量和反面假设。',
  },
  {
    title: '84E6CEDE', prompt: acid, answer: '2.87', rubric: ['两位小数'],
    kind: 'missing-given', detail: '禁用计算器，缺少 lg 1.8。',
  },
  {
    title: 'D47C97C7', prompt: '药物只能与突触后膜受体结合，请分析影响。', answer: '使递质不能结合。',
    rubric: ['阻断传递'], kind: 'missing-given', detail: '未说明是阻断剂还是激动剂。',
  },
])('MAN-268 复核拦截自检漏报且两路答案一致的 $title', async ({ title, prompt, answer, rubric, kind, detail }) => {
  const question = {
    title, prompt, answer, rubric, explanation: answer, hints: ['方向', '步骤', '思路'],
    rigor: { experiment: null, decimal: null, premises: [] },
  };
  const discipline_context = { calculatorAllowed: false };
  const recipes: string[] = [];
  let review: unknown;
  mockChat(({ messages, tools }) => {
    if (tools?.length) {
      const name = messages[0]!.content.includes('question-author-skill') ? 'question-author-skill' : 'question-verifier-skill';
      if (messages[1]!.content.startsWith('{')) review = JSON.parse(messages[1]!.content);
      return [toolCall('recipe', 'read_skill', { name })];
    }
    recipes.push(JSON.parse(messages.find(m => m.role === 'tool')!.content).instructions);
    if (recipes.length === 1) return JSON.stringify({ questions: [question] });
    if (recipes.length < 4) return JSON.stringify({ answer });
    return JSON.stringify({ comparisons: [], qualitySignals: [{ kind, detail }] });
  });
  const result = authorQuestionsWithModel({ topic: '浙江选考', discipline_context }, {
    mode: 'concept_gap', provider: deps.provider, count: 1,
  });
  await expect(result).rejects.toThrow('实质答案冲突');
  expect(review).toMatchObject({ prompt, answer, rubric, topic: '浙江选考', discipline_context, comparisons: [] });
  for (const system of [recipes[0], recipes[3]]) {
    expect(system).toContain('单一自变量');
    expect(system).toContain('唯一预期结论');
    expect(system).toContain('探究性实验');
    expect(system).toContain('lg、ln');
    expect(system).toContain('解析表达式');
    expect(system).toContain('阻断');
  }
});

it.each(['题干缺少 lg 1.8，估算 pH ≈ 2.9', 'pH = 3 − ½ lg 1.8'])('MAN-268 不误扣缺常数时的 %s', async answer => {
  const qualitySignals = [{ kind: 'missing-given', detail: '题干需补 lg 1.8 的近似值。' }];
  let system = '';
  mockChat(({ messages }) => {
    system = messages[0]!.content;
    return JSON.stringify({
      verdict: 'correct', qualitySignals,
      checks: [{
        criterion: 'pH', reference: '计算与弱酸近似相符', quote: answer, status: 'correct', earned: 0.5, possible: 0.5,
      }],
    });
  });
  const result = await assessWithAgent({
    question: acid, answer, rubric: '要求 2.87，否则不给分。', maximum: 0.5,
    context: { disciplineContext: [{ subject: '化学', calculatorAllowed: false }] },
  }, deps);
  expect(system).toContain('精确解析表达式或合理估算均给足该项分数');
  expect(system).toContain('不因未达到指定小数位扣分');
  expect(result).toMatchObject({ verdict: 'correct', score: { earned: 0.5, maximum: 0.5 }, qualitySignals, evidence: [answer] });
  expect(result.feedback).not.toContain(qualitySignals[0]!.detail);
  expect(result.errorStage).toBeUndefined();
});
